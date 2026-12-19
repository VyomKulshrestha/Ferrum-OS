// ============================================================================
// FerrumOS - Order gate (kernel side)
// ============================================================================
// docs/research/order_gate_design.md, revision 3, sections 2.1, 6.1, 6.3, 6.5,
// 8 and 9.1 (engineer E). The kernel holds the only key that can sign an
// exchange request for this boot (Ed25519, made at boot from RDRAND). The
// decision logic is `order_core::Book` (userland/order-core, engineer B); the
// time source is the verified drand beacon (`crate::beacon`, engineer C);
// process-tree revocation is `security::revoke` (engineer D). This module
// owns the key, the book, the record chain and the beacon's high-water mark,
// runs system calls 71 to 74 and the `order` operator commands, and prints
// the order lines on COM3 (COM2 is the ledger gate's alone).
//
// Locking: one `spin::Mutex<OrderState>` (ORDER). It is taken by the four
// order system calls (interrupts off) and by the `order` shell commands
// (kernel task, not preempted), and by the `order` purge hook, never by an
// interrupt handler. Code holding ORDER never takes the scheduler lock and
// never calls `revoke_tree` or a spawn: the order is SCHEDULER (released),
// then ORDER. COM3's lock is only taken inside ORDER (COM2's inside LEDGER, for
// ledger lines; the two gates never hold each other's lock).
// ============================================================================

extern crate alloc;

pub mod rtc;

use alloc::string::String;
use alloc::vec::Vec;

use gate_core::chain::Chain;
use gate_core::hex::{decode_hex, encode_hex_lower};
use gate_core::status::ReasonCode;
use order_core::abi::{InfoOut, Limits, INFO_OUT_LEN};
use order_core::book::{ClockError, OpError, SessionParams, SpawnPlan, TimeAccepted};
use order_core::num::Symbol;
use order_core::payload::{signed_line, Method, Path};
use order_core::reason::OpName;
use order_core::record::{OrderRecord, RecordCtx};
use order_core::{Book, Clock, Decision, Reason, TOKEN_SIGN, TOKEN_TIGHTEN};
use spin::Mutex;
use time_source::{KernelNow, TimeInput};
use zeroize::Zeroizing;

/// 40 lowercase hex of the commit, or `unknown`.
pub const KERNEL_BUILD: &str = crate::ledger::KERNEL_BUILD;

/// The only time source built (design 7.1); written into every record.
pub const TIME_SOURCE: &str = "beacon";

/// Program names `order run` accepts (design 6.3).
pub const PROG_AGENT: &str = "order-agent";
pub const PROG_AGENT_NOCAP: &str = "order-agent-nocap";
pub const PROG_CAUTION: &str = "order-caution";

/// Guest ports per role (design 10.1).
pub const PORT_ROOT: u16 = 8090;
pub const PORT_CHILD: u16 = 8091;
pub const PORT_GRANDCHILD: u16 = 8092;
pub const PORT_CAUTION: u16 = 8093;

/// All order state of one boot. Not `Debug`, not `Clone`: it holds the secret.
struct OrderState {
    /// The boot secret, in place from the moment RDRAND fills it until
    /// `order close` drops it (the drop overwrites it).
    secret: Option<Zeroizing<[u8; 32]>>,
    pub_key: [u8; 32],
    boot_key_id: [u8; 32],
    book: Option<Book>,
    chain: Option<Chain<OrderRecord>>,
    closed: bool,
    disabled: bool,
    /// Last `[ORDER-POLICY]` snapshot printed.
    last_policy: String,
    /// SHA-256 of the API key the operator bound (`order bind-key`).
    api_key_sha256: Option<[u8; 32]>,
    /// REVOKE records written, and the count of `kill2`/`resign`
    /// cancel-alls signed after the latest one (for the default `why`).
    kills: u64,
    /// Failed pairings per calling pid in the current round (design 7.3
    /// revision 4): `(pid, round, failures)`.
    failed: Vec<(u64, u64, u32)>,
    /// Pids `order run` started (OP_RUN) and call-73 children (GRANTED) in
    /// this boot: the only pids `order end` and `order kill` accept (kernel
    /// review 1, H5).
    known: Vec<u64>,
}

static ORDER: Mutex<OrderState> = Mutex::new(OrderState {
    secret: None,
    pub_key: [0; 32],
    boot_key_id: [0; 32],
    book: None,
    chain: None,
    closed: false,
    disabled: false,
    last_policy: String::new(),
    api_key_sha256: None,
    kills: 0,
    failed: Vec::new(),
    known: Vec::new(),
});

/// Every order gate line goes to COM3, never COM2 (the ledger gate's port).
fn out_line(line: &str) {
    crate::gatekit::port::write_line_com3(line);
}

/// The CMOS clock as Unix seconds.
fn rtc_unix() -> Option<u64> {
    let (y, mo, d, h, mi, s) = crate::security::time::read_rtc_fields()?;
    gate_core::time::unix_from_civil(y, mo, d, h, mi, s)
}

fn rtc_utc() -> String {
    rtc_unix().map(gate_core::time::format_rtc_utc).unwrap_or_default()
}

fn ctx_for(st: &OrderState, pid: u64, name: &str, capability: &str) -> RecordCtx {
    RecordCtx {
        kernel_build: String::from(KERNEL_BUILD),
        boot_key_id: encode_hex_lower(&st.boot_key_id),
        time_source: String::from(TIME_SOURCE),
        pid,
        process_name: String::from(name),
        capability: String::from(capability),
        rtc_utc: rtc_utc(),
        kernel_tick: crate::scheduler::total_ticks(),
    }
}

fn operator_ctx(st: &OrderState) -> RecordCtx {
    ctx_for(st, 0, "operator", "operator")
}

/// Append `rec` to the chain and print it on COM3, preceded by the policy
/// line when the snapshot it carries differs from the last one printed
/// (design 9.1). Returns the record's seq.
fn emit(st: &mut OrderState, rec: OrderRecord) -> u64 {
    if rec.policy != st.last_policy {
        let mut line = String::from("[ORDER-POLICY] ");
        line.push_str(&rec.policy);
        out_line(&line);
        st.last_policy = rec.policy.clone();
    }
    match st.chain.as_mut() {
        Some(chain) => {
            let sealed = chain.append(rec);
            out_line(&sealed.line());
            sealed.fields.seq
        }
        None => u64::MAX,
    }
}

/// The time step of design 5.2 step 9, done by the kernel: free heap (128
/// KiB and one 96 KiB block, else RESOURCE_LOW), then the beacon time source
/// (cache, else a BLS verification on the verification stack), which moves
/// the high-water mark. Runs with interrupts off (system call, or the shell
/// inside `without_interrupts`) and under ORDER.
struct KernelClock<'a> {
    /// The caller; 0 for operator commands, which have no allowance.
    pid: u64,
    failed: &'a mut Vec<(u64, u64, u32)>,
}

/// Failed pairings a pid may cause per round (design 7.3, revision 4).
pub const FAILED_PAIRINGS_PER_ROUND: u32 = 4;

impl Clock for KernelClock<'_> {
    /// The time source's `accept` is the only heap check (design 5.2 step 9,
    /// revision 4): it checks after its stale test and its cache, so a stale
    /// or cached beacon is never refused for the heap. Before it, the
    /// failed-verification allowance: a pid that already caused 4 failed
    /// pairings in this round gets RESOURCE_LOW for any further beacon that
    /// is neither stale nor in the verified cache, before any pairing.
    fn accept(&mut self, round: u64, sig: &[u8; 48]) -> Result<TimeAccepted, ClockError> {
        let mark = high_water();
        if self.pid != 0 {
            self.failed.retain(|&(_, r, _)| r == mark);
            let used = self.failed.iter().find(|e| e.0 == self.pid).map_or(0, |e| e.2);
            // Known valid or known failed costs no pairing; only a beacon
            // that would need one is refused once the allowance is spent.
            let unknown = matches!(crate::beacon::lookup(round, sig), crate::beacon::Cached::Unknown);
            if used >= FAILED_PAIRINGS_PER_ROUND && round >= mark && unknown {
                return Err(ClockError::ResourceLow);
            }
        }
        let before = crate::beacon::pairings();
        let res = time_accept(round, sig);
        let paired = crate::beacon::pairings() > before;
        if self.pid != 0 && paired && res == Err(ClockError::Invalid) {
            match self.failed.iter_mut().find(|e| e.0 == self.pid) {
                Some(e) => e.2 = e.2.saturating_add(1),
                None => {
                    if self.failed.len() < 4096 {
                        self.failed.push((self.pid, mark, 1));
                    }
                }
            }
        }
        res
    }
}

// The beacon time source of this boot is the one static in `crate::beacon`
// (design 7.2, revision 4); `time_accept` and `high_water` are the only ways
// the order module reaches it.

/// Offer a beacon to the time source: cache, negative cache or a BLS check
/// on the verification stack (with the heap check), then the high-water
/// mark.
fn time_accept(round: u64, sig: &[u8; 48]) -> Result<TimeAccepted, ClockError> {
    let now = KernelNow { tick: crate::scheduler::total_ticks(), rtc_unix_s: None };
    match crate::beacon::accept(&TimeInput { round, sig: *sig }, &now) {
        Ok(a) => Ok(TimeAccepted { round: a.round, round_start_ms: a.round_start_ms }),
        Err(e) => Err(time_error(e)),
    }
}

/// The high-water mark (0 before the first accepted round).
fn high_water() -> u64 {
    crate::beacon::high_water()
}

fn time_error(e: time_source::TimeError) -> ClockError {
    use time_source::TimeError as T;
    match e {
        T::Invalid => ClockError::Invalid,
        T::Stale => ClockError::Stale,
        T::Inconsistent => ClockError::Inconsistent,
        T::Unavailable => ClockError::Unavailable,
        T::Overflow => ClockError::Overflow,
        T::ResourceLow => ClockError::ResourceLow,
        T::Internal => ClockError::Internal,
    }
}

/// Offer one beacon to the time source and keep the book's round counters
/// in step (engineer B's note 2: every beacon accepted outside call 71).
fn accept_beacon(st: &mut OrderState, round: u64, sig: &[u8; 48]) -> Result<TimeAccepted, Reason> {
    let acc = {
        let mut clock = KernelClock { pid: 0, failed: &mut st.failed };
        clock.accept(round, sig).map_err(ClockError::reason)?
    };
    if let Some(book) = st.book.as_mut() {
        book.note_round(acc.round);
    }
    Ok(acc)
}

// ============================================================================
// Boot (design 8.1, 8.2)
// ============================================================================

/// Generate the order key, build the book and the chain, write BOOT, print
/// the boot line, and register the `order` purge hook. Runs once, after
/// `ledger::init()` and `beacon::init()`.
pub fn init() {
    crate::gatekit::port::init_com3();
    // The hook is registered first: a gate that cannot register must not run.
    if crate::security::revoke::register_purge_hook("order", purge_hook).is_err() {
        let mut st = ORDER.lock();
        st.disabled = true;
        out_line("[ORDER] disabled reason=purge-hook");
        drop(st);
        crate::println!("[ORDER] disabled reason=purge-hook");
        return;
    }
    let mut guard = ORDER.lock();
    let st = &mut *guard;
    if st.book.is_some() || st.disabled {
        return;
    }
    // RDRAND fills the zeroizing buffer inside the static in place; the
    // ledger key is a separate secret from a separate read.
    st.secret = Some(Zeroizing::new([0u8; 32]));
    let filled = match st.secret.as_mut() {
        Some(secret) => crate::security::rand::get_random(&mut secret[..]).is_ok(),
        None => false,
    };
    if !filled {
        st.secret = None;
        st.disabled = true;
        out_line("[ORDER] disabled reason=rng");
        drop(guard);
        crate::println!("[ORDER] disabled reason=rng");
        return;
    }
    let pk = match st.secret.as_deref() {
        Some(secret) => order_core::payload::public_key(secret),
        None => return,
    };
    st.pub_key = pk;
    st.boot_key_id = order_core::payload::boot_key_id(&pk);
    st.book = Some(Book::new(st.boot_key_id));
    st.chain = Some(Chain::new());
    // Kernel review 1, H1: the boot line names the image and the SHA-256 of
    // the ELFs `order run` and call 73 start, so a record shows which
    // programs produced it.
    let boot_line = alloc::format!(
        "[ORDER] boot pub={} spki_b64={} boot_key_id={} kernel_build={} time_source={} beacon_chain={} image={} agent_sha256={} caution_sha256={}",
        encode_hex_lower(&pk),
        order_core::payload::spki_b64(&pk),
        encode_hex_lower(&st.boot_key_id),
        KERNEL_BUILD,
        TIME_SOURCE,
        crate::beacon::CHAIN_HASH,
        crate::userspace::ORDER_IMAGE,
        encode_hex_lower(&order_core::payload::sha256(crate::userspace::order_agent_elf())),
        encode_hex_lower(&order_core::payload::sha256(crate::userspace::order_caution_elf()))
    );
    out_line(&boot_line);
    let ctx = ctx_for(st, 0, "kernel", "kernel");
    if let Some(book) = st.book.as_mut() {
        let (rec, _, _) = book.operator_record(&ctx, OpName::Boot, "boot", "");
        emit(st, rec);
    }
    drop(guard);
    // Deriving the public key left SHA-512 state over the seed below.
    crate::gatekit::wipe_stack_below::<{ 8 * 1024 }>();
    crate::println!("{}", boot_line);
}

/// The `order` purge hook (design 6.5): marks dead the grants of every pid
/// the revoke lists and of every grant below them, and drops caution
/// bindings. Called by `revoke_tree` with interrupts off and no lock held.
fn purge_hook(token: &str, pids: &[u64]) -> usize {
    if token != TOKEN_SIGN && token != TOKEN_TIGHTEN {
        return 0;
    }
    let mut st = ORDER.lock();
    match st.book.as_mut() {
        Some(book) => book.grants_mark_dead(pids).len(),
        None => 0,
    }
}

// ============================================================================
// System calls (design 2.1; the glue is src/syscall/order.rs)
// ============================================================================

/// The exact-token test (design 6.1): `cap:system:all` does not count.
pub fn holds(held: &[String], token: &str) -> bool {
    gate_core::cap::holds_exact(held, token)
}

/// What a gated call returns to the glue: the decision, the seq of its
/// record (`u64::MAX` if none), the decision tick and the TSC at the end.
pub struct Outcome {
    pub decision: alloc::boxed::Box<Decision>,
    pub seq: u64,
    pub tick: u64,
    pub tsc: u64,
}

fn no_record(reason: Reason) -> Outcome {
    Outcome { decision: alloc::boxed::Box::new(blank(reason)), seq: u64::MAX, tick: crate::scheduler::total_ticks(), tsc: crate::gatekit::rdtsc() }
}

/// A decision with only a reason (SERVICE_DISABLED, SERVICE_CLOSED).
fn blank(reason: Reason) -> Decision {
    Decision {
        reason,
        record: None,
        suppressed: false,
        signed: None,
        method: None,
        path: None,
        client_seq: 0,
        round_used: 0,
        timestamp_ms: 0,
        snapshot: String::new(),
        policy_changed: false,
        session_limits: Limits::default(),
    }
}

/// Append the decision's record (if any), print it and the signed line.
fn conclude(st: &mut OrderState, mut d: alloc::boxed::Box<Decision>) -> (alloc::boxed::Box<Decision>, u64) {
    let seq = match d.record.take() {
        Some(rec) => emit(st, rec),
        None => u64::MAX,
    };
    if seq != u64::MAX {
        if let (Some(s), Some(m), Some(p)) = (&d.signed, d.method, d.path) {
            out_line(&signed_line(seq, m, p, &s.signed_request));
        }
    }
    (d, seq)
}

/// Call 71 `OrderSign`. `input` is the kernel's one copy of the caller's
/// structure at the caller's length (empty for any pointer or length
/// failure, which the core records as BAD_ARGUMENT after the capability
/// check).
pub fn sign_call(pid: u64, name: &str, held: &[String], input: &[u8]) -> Outcome {
    let mut guard = ORDER.lock();
    let st = &mut *guard;
    if st.disabled || st.book.is_none() {
        return no_record(Reason::ServiceDisabled);
    }
    let cap = if holds(held, TOKEN_SIGN) { "order:sign" } else { "none" };
    let ctx = ctx_for(st, pid, name, cap);
    let closed = st.closed;
    let secret_copy: Option<Zeroizing<[u8; 32]>> = st.secret.as_deref().map(|s| Zeroizing::new(*s));
    let pub_key = st.pub_key;
    let decision = {
        let OrderState { book, failed, .. } = st;
        let Some(book) = book.as_mut() else {
            return no_record(Reason::ServiceDisabled);
        };
        let mut clock = KernelClock { pid, failed };
        let key = secret_copy.as_deref().map(|s| (s, &pub_key));
        // After `order close` the secret is gone; the core refuses with
        // SERVICE_CLOSED before it needs one.
        let key = if closed && key.is_none() { Some((&[0u8; 32], &pub_key)) } else { key };
        alloc::boxed::Box::new(book.sign_call(&ctx, held, input, &mut clock, key, closed))
    };
    drop(secret_copy);
    let tick = crate::scheduler::total_ticks();
    let (decision, seq) = conclude(st, decision);
    let tsc = crate::gatekit::rdtsc();
    drop(guard);
    // The signing frames lay below this one on the caller's kernel stack.
    crate::gatekit::wipe_stack_below::<{ 12 * 1024 }>();
    Outcome { decision, seq, tick, tsc }
}

/// Call 72 `OrderInfo`: the 512 bytes for `pid`.
pub fn info(pid: u64) -> Vec<u8> {
    let st = ORDER.lock();
    let Some(book) = st.book.as_ref() else {
        return InfoOut { service: 1, time_source: 1, ..InfoOut::default() }.encode();
    };
    let base = InfoOut {
        service: if st.closed { 2 } else { 0 },
        time_source: 1,
        pub_key: st.pub_key,
        boot_key_id: st.boot_key_id,
        next_record_seq: st.chain.as_ref().map_or(0, |c| c.next_seq()),
        high_water_round: high_water(),
        ..InfoOut::default()
    };
    let out = book.info(pid, base).encode();
    debug_assert_eq!(out.len(), INFO_OUT_LEN);
    out
}

/// The port of a role (design 10.1): `grandchild` 8092, other child roles
/// 8091; root agents 8090; the caution model 8093.
pub fn port_for_child_role(role: &str) -> u16 {
    if role == "grandchild" {
        PORT_GRANDCHILD
    } else {
        PORT_CHILD
    }
}

/// Call 73 `OrderSpawn`, in the three parts of design 6.2. Returns the
/// outcome and the child pid (0 if none). Each part is its own function and
/// decisions travel boxed: in the debug image the frames of one combined
/// function overflowed the caller's 32 KiB kernel stack.
pub fn spawn_call(pid: u64, name: &str, held: &[String], input: &[u8]) -> (alloc::boxed::Box<Outcome>, u64) {
    let (plan, session_name) = match spawn_part1(pid, name, held, input) {
        Ok(p) => p,
        Err(o) => return (o, 0),
    };
    let spawned = spawn_part2(&plan, &session_name);
    spawn_part3(pid, name, held, &plan, spawned)
}

/// Part 1, under ORDER: check and reserve.
#[inline(never)]
fn spawn_part1(
    pid: u64,
    name: &str,
    held: &[String],
    input: &[u8],
) -> Result<(alloc::boxed::Box<SpawnPlan>, String), alloc::boxed::Box<Outcome>> {
    let mut guard = ORDER.lock();
    let st = &mut *guard;
    if st.disabled || st.book.is_none() {
        return Err(alloc::boxed::Box::new(no_record(Reason::ServiceDisabled)));
    }
    let cap = if holds(held, TOKEN_SIGN) { "order:sign" } else { "none" };
    let ctx = ctx_for(st, pid, name, cap);
    let closed = st.closed;
    let Some(book) = st.book.as_mut() else {
        return Err(alloc::boxed::Box::new(no_record(Reason::ServiceDisabled)));
    };
    match book.spawn_check(&ctx, held, input, closed) {
        Ok(plan) => {
            let sname = book.session().map(|s| s.name.clone()).unwrap_or_default();
            Ok((alloc::boxed::Box::new(plan), sname))
        }
        Err(d) => {
            let tick = crate::scheduler::total_ticks();
            let (decision, seq) = conclude(st, d);
            Err(alloc::boxed::Box::new(Outcome { decision, seq, tick, tsc: crate::gatekit::rdtsc() }))
        }
    }
}

/// Part 2, no gate lock: spawn (takes SCHEDULER). The child's ancestor list
/// holds the caller (it is the running pid), so a revoke of any ancestor
/// reaches it.
#[inline(never)]
fn spawn_part2(plan: &SpawnPlan, session_name: &str) -> Result<u64, &'static str> {
    let role = plan_role(plan);
    let port = port_for_child_role(role);
    let context = alloc::format!("session={};role={};port={}", session_name, role, port);
    let caps = agent_caps();
    let spawned = crate::process::spawn_elf_with_flags(
        PROG_AGENT,
        crate::userspace::order_agent_elf(),
        &caps,
        Some(&context),
        true,
    );
    if spawned.is_ok() {
        crate::gatekit::note_agent_started();
    }
    spawned
}

/// Part 3, under ORDER: commit, or free the reservation.
#[inline(never)]
fn spawn_part3(
    pid: u64,
    name: &str,
    held: &[String],
    plan: &SpawnPlan,
    spawned: Result<u64, &'static str>,
) -> (alloc::boxed::Box<Outcome>, u64) {
    let mut guard = ORDER.lock();
    let st = &mut *guard;
    let (decision, child) = match (st.book.is_some(), spawned) {
        (true, Ok(child)) => {
            let ctx = ctx_for(st, child, PROG_AGENT, "order:sign");
            let d = match st.book.as_mut() {
                Some(book) => alloc::boxed::Box::new(book.spawn_commit(&ctx, plan, child)),
                None => alloc::boxed::Box::new(blank(Reason::InternalError)),
            };
            (d, child)
        }
        (true, Err(_)) => {
            let cap = if holds(held, TOKEN_SIGN) { "order:sign" } else { "none" };
            let ctx = ctx_for(st, pid, name, cap);
            let d = match st.book.as_mut() {
                Some(book) => alloc::boxed::Box::new(book.spawn_failed(&ctx, plan)),
                None => alloc::boxed::Box::new(blank(Reason::InternalError)),
            };
            (d, 0)
        }
        (false, _) => (alloc::boxed::Box::new(blank(Reason::InternalError)), 0),
    };
    let tick = crate::scheduler::total_ticks();
    let (decision, seq) = conclude(st, decision);
    if decision.reason == Reason::Granted && child != 0 && st.known.len() < 65_536 {
        st.known.push(child);
    }
    drop(guard);
    // A child whose grant is not live (the session changed in between) is
    // stopped at once: it holds the token but could never sign, and a stray
    // process must not act in a later session.
    let child = if decision.reason == Reason::Granted {
        child
    } else {
        if child != 0 {
            crate::scheduler::kill(child);
        }
        0
    };
    (alloc::boxed::Box::new(Outcome { decision, seq, tick, tsc: crate::gatekit::rdtsc() }), child)
}

fn plan_role(plan: &SpawnPlan) -> &str {
    let end = plan.role.iter().position(|&b| b == 0).unwrap_or(plan.role.len());
    core::str::from_utf8(&plan.role[..end]).unwrap_or("child")
}

fn agent_caps() -> Vec<String> {
    alloc::vec![String::from(TOKEN_SIGN), String::from("cap:net:connect"), String::from("cap:fs:read")]
}

/// Call 74 `OrderTighten`.
pub fn tighten_call(pid: u64, name: &str, held: &[String], input: &[u8]) -> Outcome {
    let mut guard = ORDER.lock();
    let st = &mut *guard;
    if st.disabled || st.book.is_none() {
        return no_record(Reason::ServiceDisabled);
    }
    let cap = if holds(held, TOKEN_TIGHTEN) { "order:tighten" } else { "none" };
    let ctx = ctx_for(st, pid, name, cap);
    let closed = st.closed;
    let d = match st.book.as_mut() {
        Some(book) => alloc::boxed::Box::new(book.tighten_call(&ctx, held, input, closed)),
        None => alloc::boxed::Box::new(blank(Reason::ServiceDisabled)),
    };
    let tick = crate::scheduler::total_ticks();
    let (decision, seq) = conclude(st, d);
    Outcome { decision, seq, tick, tsc: crate::gatekit::rdtsc() }
}

/// Seq the next record will get (self-tests and `order status`).
pub fn next_record_seq() -> Option<u64> {
    ORDER.lock().chain.as_ref().map(|c| c.next_seq())
}

// ============================================================================
// Operator commands (design 9.1). `src/shell/commands.rs` checks the root
// session for every subcommand except `status` before calling `command`.
// Errors go to the console only; COM3 gets nothing on an error unless the
// design names a record for it (`order beacon`, `order cancel-all`).
// ============================================================================

/// Strict decimal: digits only, no sign, no leading zero, at most 20 digits.
fn parse_u64(s: &str) -> Option<u64> {
    if s.is_empty() || s.len() > 20 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if s.len() > 1 && s.starts_with('0') {
        return None;
    }
    s.parse::<u64>().ok()
}

/// 96 lowercase or uppercase hex characters into 48 bytes.
fn parse_sig(s: &str) -> Option<[u8; 48]> {
    if s.len() != 96 {
        return None;
    }
    let v = decode_hex(s).ok()?;
    v.as_slice().try_into().ok()
}

/// `[a-z0-9-]{1,16}` (the role alphabet of design 2.8).
fn role_ok(role: &str) -> bool {
    !role.is_empty()
        && role.len() <= 16
        && role.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn usage() {
    crate::println!("usage: order status | head | export <from_seq> | probe-addresses | close");
    crate::println!("       order beacon <round> <sig_hex96> | bind-key <sha256_hex64> | account-check");
    crate::println!("       order session open <name> pref=<n> unit=<n> q=<n> v=<n> k=<n> s=<n> collar=<n> opr=<n> mpr=<n> thr=<n>");
    crate::println!("       order session close | session reenable | allow <symbol> | disallow <symbol>");
    crate::println!("       order run order-agent <role> | run order-agent-nocap <role> | run order-caution");
    crate::println!("       order end <pid> | kill <pid> <round> <sig_hex96> | cancel-all <kill2|sweep|resign> <round> <sig_hex96>");
    crate::println!("       order rtc-shift <+|-><seconds> | selftest stack-guard");
}

fn op_error_text(e: OpError) -> &'static str {
    e.name()
}

/// Entry point of the shell's `order` command after its root check.
pub fn command(args: &[&str]) {
    match args {
        ["status"] => status(),
        ["head"] => head(),
        ["export", from] => match parse_u64(from) {
            Some(f) => export(f),
            None => usage(),
        },
        ["probe-addresses"] => probe_addresses(),
        ["close"] => close(),
        ["beacon", round, sig] => match (parse_u64(round), parse_sig(sig)) {
            (Some(r), Some(s)) => op_beacon(r, &s, sig),
            (Some(r), None) => op_beacon_badsig(r),
            _ => usage(),
        },
        ["bind-key", h] => bind_key(h),
        ["account-check"] => account_check(),
        ["session", "open", name, rest @ ..] => session_open(name, rest),
        ["session", "close"] => session_close(),
        ["session", "reenable"] => session_reenable(),
        ["allow", sym] => set_allowed(sym, true),
        ["disallow", sym] => set_allowed(sym, false),
        ["run", prog] if *prog == PROG_CAUTION => run(prog, "caution"),
        ["run", prog, role] if *prog == PROG_AGENT || *prog == PROG_AGENT_NOCAP => run(prog, role),
        ["end", pid] => end(pid),
        ["kill", pid, round, sig] => kill(pid, round, sig),
        ["cancel-all", why, round, sig] => cancel_all_cmd(why, round, sig),
        ["rtc-shift", v] => rtc_shift(v),
        ["selftest", "stack-guard"] => selftest_stack_guard(),
        _ => usage(),
    }
}

/// Run `f` under ORDER with the service open (not disabled); console
/// message otherwise.
fn with_open<R>(f: impl FnOnce(&mut OrderState) -> R) -> Option<R> {
    let mut guard = ORDER.lock();
    let st = &mut *guard;
    if st.disabled || st.book.is_none() {
        drop(guard);
        crate::println!("order: service disabled");
        return None;
    }
    if st.closed {
        drop(guard);
        crate::println!("order: service closed");
        return None;
    }
    Some(f(st))
}

fn status() {
    let st = ORDER.lock();
    if st.disabled || st.book.is_none() {
        drop(st);
        crate::println!("order status: service=disabled");
        return;
    }
    let service = if st.closed { "closed" } else { "open" };
    let book = st.book.as_ref();
    let snapshot = book.map(|b| b.snapshot(TIME_SOURCE)).unwrap_or_default();
    let exposure = book.map(|b| b.exposure()).unwrap_or_default();
    let grants = book.map_or(0, |b| b.grants().len());
    let live = book.map_or(0, |b| b.grants().iter().filter(|g| g.live).count());
    let issued = book.map_or(0, |b| b.issued().len());
    let pub_hex = encode_hex_lower(&st.pub_key);
    let id_hex = encode_hex_lower(&st.boot_key_id);
    let next = st.chain.as_ref().map_or(0, |c| c.next_seq());
    let mark = high_water();
    let bound = st.api_key_sha256.is_some();
    drop(st);
    crate::println!("order status: service={} time_source={} {}", service, TIME_SOURCE, snapshot);
    crate::println!("order status: pub={} boot_key_id={} kernel_build={}", pub_hex, id_hex, KERNEL_BUILD);
    crate::println!(
        "order status: next_record_seq={} high_water_round={} exposure={} grants={} live_grants={} issued_ids={} api_key_bound={}",
        next, mark, exposure, grants, live, issued, bound
    );
    match crate::gatekit::weakened() {
        Some(r) => crate::println!("order status: protections_weakened=yes by={} (order run refused for this boot)", r),
        None => crate::println!("order status: protections_weakened=no agents_started={}", crate::gatekit::agents_started()),
    }
    crate::beacon::print_status();
}

fn head_line(st: &OrderState) -> Option<String> {
    let secret = st.secret.as_deref()?;
    let last = st.chain.as_ref()?.last()?;
    Some(gate_core::head::line(
        "[ORDER-HEAD] ",
        "FERRUM-ORDER-HEAD-V1",
        secret,
        &encode_hex_lower(&st.boot_key_id),
        last.fields.seq,
        &last.sha256_hex(),
    ))
}

fn head() {
    let st = ORDER.lock();
    if st.disabled {
        drop(st);
        crate::println!("order: service disabled");
        return;
    }
    if st.secret.is_none() {
        drop(st);
        crate::println!("order: closed; the head was printed at close");
        return;
    }
    match head_line(&st) {
        Some(line) => {
            out_line(&line);
            drop(st);
            crate::gatekit::wipe_shell_stack();
            crate::println!("order: head printed on the gate port");
        }
        None => {
            drop(st);
            crate::println!("order: no records");
        }
    }
}

fn export(from: u64) {
    let st = ORDER.lock();
    let Some(chain) = st.chain.as_ref() else {
        drop(st);
        crate::println!("order: service disabled");
        return;
    };
    let mut n = 0u64;
    for r in chain.export_from(from) {
        out_line(&r.line());
        n += 1;
    }
    drop(st);
    crate::println!("order: exported {} record(s) from seq {}", n, from);
}

/// `order probe-addresses` (design 8.4, K14 (c)): one `[ORDER-PROBE]` line on
/// COM3 with the state, the secret, the heap and the physical aliases of the
/// pages that hold the state. Writes no record.
fn probe_addresses() {
    let state_virt = &ORDER as *const _ as u64;
    let state_bytes = core::mem::size_of::<Mutex<OrderState>>() as u64;
    let secret_virt = ORDER.lock().secret.as_ref().map(|s| s.as_ptr() as u64);
    let offset = crate::gatekit::phys_offset();
    let mut line = alloc::format!(
        "[ORDER-PROBE] state=0x{:016x} state_bytes={} heap=0x{:016x} heap_bytes={}",
        state_virt,
        state_bytes,
        crate::memory::heap::HEAP_START,
        crate::memory::heap::HEAP_SIZE
    );
    match secret_virt {
        Some(v) => {
            line.push_str(&alloc::format!(" secret=0x{:016x}", v));
            match crate::gatekit::translate(v) {
                Some(p) => line.push_str(&alloc::format!(" secret_alias=0x{:016x}", offset + p)),
                None => line.push_str(" secret_alias=unmapped"),
            }
        }
        None => line.push_str(" secret=none"),
    }
    let first = state_virt & !0xFFF;
    let last = (state_virt + state_bytes.saturating_sub(1)) & !0xFFF;
    let mut page = first;
    while page <= last {
        match crate::gatekit::translate(page) {
            Some(p) => line.push_str(&alloc::format!(" state_alias=0x{:016x}", offset + p)),
            None => line.push_str(" state_alias=unmapped"),
        }
        page += 0x1000;
    }
    {
        let _guard = ORDER.lock();
        out_line(&line);
    }
    crate::println!("order: probe addresses printed on the gate port");
}

/// `order close` (design 8.3 step 5): OP_CLOSE, the signed head, then the
/// secret is dropped (zeroized) and every later call is SERVICE_CLOSED.
fn close() {
    let done = with_open(|st| {
        let ctx = operator_ctx(st);
        let rec = match st.book.as_mut() {
            Some(book) => book.operator_record(&ctx, OpName::OpClose, "operator", "").0,
            None => return false,
        };
        emit(st, rec);
        if let Some(line) = head_line(st) {
            out_line(&line);
        }
        st.closed = true;
        st.secret = None;
        true
    });
    if done == Some(true) {
        crate::gatekit::wipe_shell_stack();
        crate::println!("order: closed; the stored secret is zeroed");
    }
}

/// `order beacon <round> <sig>`: offer a beacon to the time source; OP_BEACON
/// either way (a refusal names the reason in `detail`).
fn op_beacon(round: u64, sig: &[u8; 48], _text: &str) {
    let r = with_open(|st| {
        let result = x86_64::instructions::interrupts::without_interrupts(|| accept_beacon(st, round, sig));
        let ctx = operator_ctx(st);
        let detail = match &result {
            Ok(_) => String::from("beacon=ok"),
            Err(e) => alloc::format!("typed={};beacon={}", round, e.name()),
        };
        if let Some(book) = st.book.as_mut() {
            let (mut rec, _, _) = book.operator_record(&ctx, OpName::OpBeacon, "operator", &detail);
            if let Ok(a) = &result {
                rec.round = a.round;
                rec.round_start_ms = a.round_start_ms;
            }
            emit(st, rec);
        }
        result
    });
    match r {
        Some(Ok(a)) => crate::println!("order: beacon round {} accepted; high_water={}", a.round, a.round),
        Some(Err(e)) => crate::println!("order: beacon refused: {}", e.name()),
        None => {}
    }
}

/// A signature that is not 96 hex characters: BEACON_INVALID, recorded.
fn op_beacon_badsig(round: u64) {
    let r = with_open(|st| {
        let ctx = operator_ctx(st);
        let detail = alloc::format!("typed={};beacon=BEACON_INVALID", round);
        if let Some(book) = st.book.as_mut() {
            let (rec, _, _) = book.operator_record(&ctx, OpName::OpBeacon, "operator", &detail);
            emit(st, rec);
        }
    });
    if r.is_some() {
        crate::println!("order: beacon refused: BEACON_INVALID (signature is not 96 hex characters)");
    }
}

fn bind_key(h: &str) {
    let bytes = match decode_hex(h) {
        Ok(v) if v.len() == 32 && h.len() == 64 => v,
        _ => {
            crate::println!("order: bind-key needs the SHA-256 of the API key as 64 hex characters");
            return;
        }
    };
    let mut hash = [0u8; 32];
    hash.copy_from_slice(&bytes);
    let lower = encode_hex_lower(&hash);
    let r = with_open(|st| {
        st.api_key_sha256 = Some(hash);
        let ctx = operator_ctx(st);
        let detail = alloc::format!("api_key_sha256={}", lower);
        if let Some(book) = st.book.as_mut() {
            let (rec, _, _) = book.operator_record(&ctx, OpName::OpBindKey, "operator", &detail);
            emit(st, rec);
        }
    });
    if r.is_some() {
        crate::println!("order: API key hash bound");
    }
}

/// The accepted round at the mark, for operator signatures that do not take
/// a beacon of their own (`order account-check`).
fn at_mark(_st: &OrderState) -> Option<TimeAccepted> {
    let round = high_water();
    let start = time_source::round_start_ms(round)?;
    Some(TimeAccepted { round, round_start_ms: start })
}

fn account_check() {
    let r = with_open(|st| {
        let Some(acc) = at_mark(st) else {
            return Err("no beacon accepted yet (order beacon first)");
        };
        let ctx = operator_ctx(st);
        let pub_key = st.pub_key;
        let secret = st.secret.as_deref().map(|s| Zeroizing::new(*s));
        let Some(secret) = secret else {
            return Err("no secret");
        };
        let res = match st.book.as_mut() {
            Some(book) => book.account_check(&ctx, acc, &secret, &pub_key),
            None => return Err("service disabled"),
        };
        drop(secret);
        match res {
            Ok((rec, signed)) => {
                let seq = emit(st, rec);
                out_line(&signed_line(seq, Method::Get, Path::Account, &signed.signed_request));
                Ok(seq)
            }
            Err(e) => Err(op_error_text(e)),
        }
    });
    crate::gatekit::wipe_shell_stack();
    match r {
        Some(Ok(seq)) => crate::println!("order: account check signed (record {})", seq),
        Some(Err(e)) => crate::println!("order: refused: {}", e),
        None => {}
    }
}

/// `order session open <name> pref=.. unit=.. q=.. v=.. k=.. s=.. collar=..
/// opr=.. mpr=.. thr=..` (design 5.5): the ten values in this order.
fn session_open(name: &str, rest: &[&str]) {
    const KEYS: [&str; 10] = ["pref", "unit", "q", "v", "k", "s", "collar", "opr", "mpr", "thr"];
    if rest.len() != KEYS.len() {
        return usage();
    }
    let mut vals = [0u64; 10];
    for (i, (arg, key)) in rest.iter().zip(KEYS.iter()).enumerate() {
        let Some((k, v)) = arg.split_once('=') else { return usage() };
        if k != *key {
            return usage();
        }
        let Some(v) = parse_u64(v) else { return usage() };
        vals[i] = v;
    }
    let u32v = |v: u64| u32::try_from(v).ok();
    let (Some(collar), Some(opr), Some(mpr), Some(thr)) = (u32v(vals[6]), u32v(vals[7]), u32v(vals[8]), u32v(vals[9])) else {
        crate::println!("order: refused: OUT_OF_RANGE");
        return;
    };
    let params = SessionParams {
        name: String::from(name),
        p_ref: vals[0],
        unit: vals[1],
        limits: Limits {
            q_ord: vals[2],
            v_ord: vals[3],
            k_max: vals[4],
            s_max: vals[5],
            collar_bps: collar,
            orders_per_round: opr,
            msgs_per_round: mpr,
            throttle: thr,
        },
    };
    let r = with_open(|st| {
        let ctx = operator_ctx(st);
        let res = match st.book.as_mut() {
            Some(book) => book.session_open(&ctx, &params),
            None => return Err(OpError::Internal),
        };
        let (recs, _) = res?;
        let mut last = 0;
        for rec in recs {
            last = emit(st, rec);
        }
        Ok(last)
    });
    match r {
        Some(Ok(seq)) => crate::println!("order: session {} open (record {})", name, seq),
        Some(Err(e)) => crate::println!("order: refused: {}", op_error_text(e)),
        None => {}
    }
}

fn session_close() {
    let r = with_open(|st| {
        let ctx = operator_ctx(st);
        let rec = match st.book.as_mut() {
            Some(book) => book.session_close(&ctx)?,
            None => return Err(OpError::Internal),
        };
        Ok(emit(st, rec))
    });
    match r {
        Some(Ok(seq)) => crate::println!("order: session closed (record {})", seq),
        Some(Err(e)) => crate::println!("order: refused: {}", op_error_text(e)),
        None => {}
    }
}

fn session_reenable() {
    let r = with_open(|st| {
        let ctx = operator_ctx(st);
        let rec = match st.book.as_mut() {
            Some(book) => book.session_reenable(&ctx)?,
            None => return Err(OpError::Internal),
        };
        Ok(emit(st, rec))
    });
    match r {
        Some(Ok(seq)) => crate::println!("order: session reenabled (record {})", seq),
        Some(Err(e)) => crate::println!("order: refused: {}", op_error_text(e)),
        None => {}
    }
}

fn set_allowed(sym: &str, allowed: bool) {
    let Some(symbol) = Symbol::from_name(sym) else {
        crate::println!("order: unknown symbol (BTCUSDT or ETHUSDT)");
        return;
    };
    let r = with_open(|st| {
        let ctx = operator_ctx(st);
        let (rec, _) = match st.book.as_mut() {
            Some(book) => book.set_allowed(&ctx, symbol, allowed)?,
            None => return Err(OpError::Internal),
        };
        Ok(emit(st, rec))
    });
    match r {
        Some(Ok(seq)) => crate::println!("order: allow list changed (record {})", seq),
        Some(Err(e)) => crate::println!("order: refused: {}", op_error_text(e)),
        None => {}
    }
}

/// `order run order-agent <role>` / `order-agent-nocap <role>` /
/// `order-caution` (design 6.3).
fn run(prog: &str, role: &str) {
    if !role_ok(role) {
        crate::println!("order: refused: role must be [a-z0-9-]{{1,16}}");
        return;
    }
    let pending = crate::gatekit::pending_prompts();
    if !pending.is_empty() {
        crate::println!("order: refused: a confirmation prompt is pending (pid {:?})", pending);
        return;
    }
    if let Some(reason) = crate::gatekit::weakened() {
        crate::println!("order: refused: protections were weakened in this boot ({})", reason);
        return;
    }
    let session = {
        let st = ORDER.lock();
        let refusal = if st.disabled || st.book.is_none() {
            Some("service disabled")
        } else if st.closed {
            Some("service closed")
        } else {
            None
        };
        let session = st.book.as_ref().and_then(|b| b.session().map(|s| (s.id, s.name.clone())));
        drop(st);
        if let Some(r) = refusal {
            crate::println!("order: refused: {}", r);
            return;
        }
        match session {
            Some(s) => s,
            None => {
                crate::println!("order: refused: NO_SESSION");
                return;
            }
        }
    };
    let (caps, port, elf): (Vec<String>, u16, &[u8]) = if prog == PROG_AGENT {
        (agent_caps(), PORT_ROOT, crate::userspace::order_agent_elf())
    } else if prog == PROG_AGENT_NOCAP {
        (
            alloc::vec![String::from("cap:net:connect"), String::from("cap:fs:read")],
            PORT_ROOT,
            crate::userspace::order_agent_elf(),
        )
    } else {
        (
            alloc::vec![String::from(TOKEN_TIGHTEN), String::from("cap:net:connect"), String::from("cap:fs:read")],
            PORT_CAUTION,
            crate::userspace::order_caution_elf(),
        )
    };
    let context = alloc::format!("session={};role={};port={}", session.1, role, port);
    crate::process::reap_dead();
    let pid = match crate::process::spawn_elf_with_flags(prog, elf, &caps, Some(&context), true) {
        Ok(pid) => pid,
        Err(e) => {
            crate::println!("order: spawn failed: {}", e);
            return;
        }
    };
    crate::gatekit::note_agent_started();
    // The shell is a kernel task and is not preempted before its next
    // safepoint, so the new task cannot run before its grant exists.
    let mut guard = ORDER.lock();
    let st = &mut *guard;
    let bound: Result<(), OpError> = match st.book.as_mut() {
        Some(book) if prog == PROG_AGENT => book.root_grant(pid).map(|_| ()),
        Some(book) if prog == PROG_CAUTION => book.bind_caution(pid),
        Some(_) => Ok(()),
        None => Err(OpError::Internal),
    };
    if let Err(e) = bound {
        drop(guard);
        crate::scheduler::kill(pid);
        crate::println!("order: refused after spawn ({}); pid {} killed", op_error_text(e), pid);
        return;
    }
    if st.known.len() < 65_536 {
        st.known.push(pid);
    }
    let run_line = alloc::format!(
        "[ORDER] run pid={} program={} role={} port={} session={}:{}",
        pid, prog, role, port, session.0, session.1
    );
    out_line(&run_line);
    let ctx = ctx_for(st, pid, prog, "operator");
    let detail = alloc::format!("program={};role={};port={}", prog, role, port);
    if let Some(book) = st.book.as_mut() {
        let (rec, _, _) = book.operator_record(&ctx, OpName::OpRun, "operator", &detail);
        emit(st, rec);
    }
    drop(guard);
    crate::println!("{}", run_line);
}

fn pid_list(v: &[u64]) -> String {
    let mut s = String::new();
    for (i, p) in v.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&alloc::format!("{}", p));
    }
    s
}

/// Revoke both order tokens from `root`'s tree. Never called with ORDER
/// held: the purge hook takes it.
fn revoke_both(root: u64) -> (Vec<u64>, Vec<u64>, u64) {
    let mut pids: Vec<u64> = Vec::new();
    let mut exited: Vec<u64> = Vec::new();
    let mut epoch = 0;
    for token in [TOKEN_SIGN, TOKEN_TIGHTEN] {
        if let Ok(r) = crate::security::revoke::revoke_tree(root, token) {
            for p in r.pids {
                if !pids.contains(&p) {
                    pids.push(p);
                }
            }
            for p in r.exited {
                if !exited.contains(&p) {
                    exited.push(p);
                }
            }
            epoch = r.epoch;
        }
    }
    pids.sort_unstable();
    exited.sort_unstable();
    (pids, exited, epoch)
}

/// Parse an operator pid: refused (no record) for a non-number, pid 0, a pid
/// never issued in this boot (design 6.3, 6.5), or one that no `order run`
/// started and no call 73 granted (kernel review 1, H5).
fn issued_pid(cmd: &str, text: &str) -> Option<u64> {
    // Kernel review 1, H5: only a pid `order run` started or call 73
    // granted in this boot (never init, the shell or a desktop task).
    match parse_u64(text) {
        Some(p) if p != 0 && crate::scheduler::pid_was_issued(p) && ORDER.lock().known.contains(&p) => Some(p),
        Some(_) => {
            crate::println!("[ORDER] refused order {} reason=PID_UNKNOWN", cmd);
            None
        }
        None => {
            crate::println!("[ORDER] refused order {} reason=BAD_ARGUMENT", cmd);
            None
        }
    }
}

/// `order end <pid>` (design 6.3): in one interrupts-off section revoke both
/// tokens in the tree, stop every live member either revoke listed, then one
/// OP_END record. No cancel-all.
fn end(pid_text: &str) {
    let Some(root) = issued_pid("end", pid_text) else { return };
    let done = x86_64::instructions::interrupts::without_interrupts(|| {
        let (pids, exited, _epoch) = revoke_both(root);
        for p in &pids {
            crate::scheduler::kill(*p);
        }
        let mut guard = ORDER.lock();
        let st = &mut *guard;
        if st.book.is_none() {
            return (pids, None);
        }
        let ctx = operator_ctx(st);
        let detail = alloc::format!("root={};pids={};exited={}", root, pid_list(&pids), pid_list(&exited));
        let rec = st.book.as_mut().map(|b| b.operator_record(&ctx, OpName::OpEnd, "operator", &detail).0);
        let seq = rec.map(|r| emit(st, r));
        (pids, seq)
    });
    crate::println!("order: ended pid {} and its tree: stopped {:?} (record {:?})", root, done.0, done.1);
}

/// `order kill <pid> <round> <sig_hex96>` (design 6.5): one interrupts-off
/// section. (0) A pid never issued or a signature that is not 96 hex
/// characters refuses the command with no record. (1) Verify the beacon and
/// offer it to the time source; a kill is never refused for time: an invalid
/// or stale beacon is noted and the kill goes on with the current mark.
/// Operator commands have no failed-pairing allowance. (2) Revoke both tokens
/// in the tree (the purge hook marks every grant in it dead). (3) REVOKE
/// record at the mark R, cancel-all #1 signed at `round_start_ms(R)`,
/// CANCEL_ALL record (`why=kill1`) and its `[ORDER-SIGNED]` line.
fn kill(pid_text: &str, round_text: &str, sig_text: &str) {
    let Some(root) = issued_pid("kill", pid_text) else { return };
    let (Some(round), Some(sig)) = (parse_u64(round_text), parse_sig(sig_text)) else {
        crate::println!("[ORDER] refused order kill reason=BAD_ARGUMENT");
        return;
    };
    let msg = x86_64::instructions::interrupts::without_interrupts(|| {
        // Step 1, under ORDER.
        let beacon_note: String = {
            let mut guard = ORDER.lock();
            let st = &mut *guard;
            if st.disabled || st.book.is_none() {
                String::from("SERVICE_DISABLED")
            } else {
                match accept_beacon(st, round, &sig) {
                    Ok(_) => String::from("ok"),
                    Err(e) => String::from(e.name()),
                }
            }
        };
        // Step 2, no gate lock.
        let (pids, exited, epoch) = revoke_both(root);
        // Step 3, under ORDER.
        let mut guard = ORDER.lock();
        let st = &mut *guard;
        if st.disabled || st.book.is_none() {
            return alloc::format!("tokens revoked from {:?}; service disabled, no record", pids);
        }
        let mark = high_water();
        let ctx = operator_ctx(st);
        let detail = alloc::format!(
            "root={};pids={};exited={};epoch={};beacon={}",
            root,
            pid_list(&pids),
            pid_list(&exited),
            epoch,
            beacon_note
        );
        let rec = st.book.as_mut().map(|b| {
            let (mut r, _, _) = b.operator_record(&ctx, OpName::Revoke, "revoke", &detail);
            r.round = mark;
            r
        });
        let revoke_seq = rec.map(|r| emit(st, r)).unwrap_or(u64::MAX);
        st.kills = st.kills.saturating_add(1);
        let cancel = sign_cancel_all(st, "kill1");
        alloc::format!(
            "REVOKE record {} at round {} (beacon={}); tokens revoked from {:?}; cancel-all #1: {}",
            revoke_seq, mark, beacon_note, pids, cancel
        )
    });
    crate::gatekit::wipe_shell_stack();
    crate::println!("order: kill: {}", msg);
}

/// Sign a cancel-all at the mark; append CANCEL_ALL and print the signed
/// line. Returns a console text.
fn sign_cancel_all(st: &mut OrderState, why: &str) -> String {
    if st.closed {
        return String::from("not signed: service closed");
    }
    let Some(acc) = at_mark(st) else {
        return String::from("not signed: no beacon accepted in this boot");
    };
    let pub_key = st.pub_key;
    let Some(secret) = st.secret.as_deref().map(|s| Zeroizing::new(*s)) else {
        return String::from("not signed: no secret");
    };
    let ctx = operator_ctx(st);
    let res = match st.book.as_mut() {
        Some(book) => book.cancel_all(&ctx, why, "", acc, &secret, &pub_key),
        None => return String::from("not signed: service disabled"),
    };
    drop(secret);
    match res {
        Ok((rec, signed)) => {
            let seq = emit(st, rec);
            out_line(&signed_line(seq, Method::Delete, Path::OpenOrders, &signed.signed_request));
            alloc::format!("signed at round {} (record {})", acc.round, seq)
        }
        Err(e) => alloc::format!("not signed: {}", op_error_text(e)),
    }
}

/// `order cancel-all <kill2|sweep|resign> <round> <sig_hex96>` (design 6.5,
/// revision 4): verify the beacon and sign a cancel-all at that round's
/// start, `why` as typed. A beacon that is refused (invalid, below the mark,
/// RESOURCE_LOW, INTERNAL_ERROR) writes a refused CANCEL_ALL record and signs
/// nothing. A `why` outside the three, or a round or signature that does not
/// parse, refuses the command with no record.
fn cancel_all_cmd(why: &str, round_text: &str, sig_text: &str) {
    if !matches!(why, "kill2" | "sweep" | "resign") {
        crate::println!("[ORDER] refused order cancel-all reason=BAD_ARGUMENT (why is kill2, sweep or resign)");
        return;
    }
    let (Some(round), Some(sig)) = (parse_u64(round_text), parse_sig(sig_text)) else {
        crate::println!("[ORDER] refused order cancel-all reason=BAD_ARGUMENT");
        return;
    };
    let r = with_open(|st| {
        x86_64::instructions::interrupts::without_interrupts(|| match accept_beacon(st, round, &sig) {
            Err(e) => {
                let ctx = operator_ctx(st);
                let detail = alloc::format!("why={};typed={}", why, round);
                if let Some(book) = st.book.as_mut() {
                    let (mut rec, _, _) = book.operator_record(&ctx, OpName::CancelAll, "cancel_all", &detail);
                    rec.decision = String::from("refused");
                    rec.reason_code = String::from(e.name());
                    rec.symbol = String::from("BTCUSDT");
                    rec.round = 0;
                    emit(st, rec);
                }
                alloc::format!("refused: {}", e.name())
            }
            // Signed at the round just accepted, which is now the mark.
            Ok(_) => sign_cancel_all(st, why),
        })
    });
    crate::gatekit::wipe_shell_stack();
    if let Some(m) = r {
        crate::println!("order: cancel-all {}", m);
    }
}

/// `order rtc-shift <+|-><seconds>` (design 9.1, K19 (d)): the kernel moves
/// its own CMOS clock; OP_RTC. The order path never reads the calendar
/// clock for a timestamp, so this changes no signed request.
fn rtc_shift(v: &str) {
    let (neg, digits) = match v.as_bytes().first() {
        Some(b'+') => (false, &v[1..]),
        Some(b'-') => (true, &v[1..]),
        _ => return usage(),
    };
    let Some(secs) = parse_u64(digits).filter(|s| *s <= 86_400 * 366) else {
        return usage();
    };
    let r = with_open(|st| {
        let before = rtc_unix();
        let res = rtc::shift(if neg { -(secs as i64) } else { secs as i64 });
        let after = rtc_unix();
        let ctx = operator_ctx(st);
        let detail = alloc::format!("shift={}{}", if neg { "-" } else { "+" }, secs);
        crate::println!(
            "order: rtc before={} after={} result={}",
            before.unwrap_or(0),
            after.unwrap_or(0),
            if res.is_ok() { "ok" } else { "failed" }
        );
        if let Some(book) = st.book.as_mut() {
            let (rec, _, _) = book.operator_record(&ctx, OpName::OpRtc, "operator", &detail);
            emit(st, rec);
        }
        res
    });
    match r {
        Some(Ok(())) => crate::println!("order: CMOS clock moved by {}{} s", if neg { "-" } else { "+" }, secs),
        Some(Err(e)) => crate::println!("order: rtc-shift failed: {}", e),
        None => {}
    }
}

/// `order selftest stack-guard` (design 7.3): latch the protections (no gate
/// agent may run in this boot), then overflow the verification stack on
/// purpose; a correct kernel stops with a DOUBLE FAULT on COM1.
fn selftest_stack_guard() {
    if crate::gatekit::agents_started() > 0 {
        crate::println!("order: refused: a gate agent was started in this boot");
        return;
    }
    crate::gatekit::mark_weakened_text(String::from("order selftest stack-guard"));
    crate::beacon::selftest::guard_test();
}
