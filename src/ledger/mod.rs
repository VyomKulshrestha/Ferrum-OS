// ============================================================================
// FerrumOS - Ledger gate, stage 1 (kernel side)
// ============================================================================
// docs/research/ledger_gate_stage1_design.md (revision 2). The kernel holds the
// only key that can sign an XRPL Testnet Payment for this boot's account, made
// at boot from RDRAND. The decision logic is `ledger_core::Gate` (userland/
// ledger-core, Engineer A); this module owns it, holds the boot secret, the
// bound subjects by pid, and prints the ledger lines on COM2.
//
// Locking: one `spin::Mutex<LedgerState>`. It is taken by the three ledger
// system calls (interrupts off) and by the `ledger` shell commands (kernel
// task, not preempted), never by an interrupt handler. Code holding it never
// takes the scheduler lock, so the order is always SCHEDULER (or none) before
// LEDGER, and COM2's lock is only taken inside LEDGER.
// ============================================================================

extern crate alloc;

pub mod signers;
pub mod uart;

use alloc::string::String;
use alloc::vec::Vec;

use ledger_core::abi::{InfoOut, INFO_OUT_LEN};
use ledger_core::gate::{AGENT_NAME, AGENT_NOCAP_NAME, DISABLED_LINE};
use ledger_core::policy::PolicyError;
use ledger_core::{Arm, Caller, Clock, Decision, Gate, GateConfig, OpError, OperatorOutcome, SignerChoice};
use spin::Mutex;
use zeroize::Zeroizing;

/// The capability token that lets a process call 68 and 69. Checked as an
/// exact token: `cap:system:all` does not grant it (design 4.2).
pub const LEDGER_SIGN_TOKEN: &str = "cap:ledger:sign";

/// 40 lowercase hex of the commit, or `unknown` (build.rs, design 14.2).
pub const KERNEL_BUILD: &str = match option_env!("FERRUM_KERNEL_BUILD") {
    Some(s) => s,
    None => "unknown",
};

/// Kernel ticks per second (`PIT_HZ`).
const TICKS_PER_SECOND: u64 = 1000 / crate::interrupts::PIT_TICK_MS;

/// Why the service is disabled, when it is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Disabled {
    /// RDRAND missing or failing at boot (design 2, step 1).
    Rng,
    /// `Gate::boot` refused the configuration: a build defect.
    Gate,
}

/// All ledger state of one boot. Deliberately not `Debug` and not `Clone`:
/// it holds the secret.
struct LedgerState {
    /// The boot secret, in place inside this static from the moment RDRAND
    /// fills it until `ledger close` drops it (the drop overwrites it).
    secret: Option<Zeroizing<[u8; 32]>>,
    /// The gate; `None` before `init` and when the service is disabled.
    gate: Option<Gate>,
    /// Bound subject by pid (design 4.2). Pids are never reused in a boot.
    subjects: Vec<(u64, String)>,
    disabled: Option<Disabled>,
}

static LEDGER: Mutex<LedgerState> = Mutex::new(LedgerState {
    secret: None,
    gate: None,
    subjects: Vec::new(),
    disabled: None,
});

/// Passed to the gate when no secret exists (after `ledger close`). The
/// gate refuses every call once closed before it reads the secret, and a
/// signature with this key could never match the boot public key (`sign`
/// checks that the secret gives the payment's signing key).
static NO_SECRET: [u8; 32] = [0; 32];

/// Print on COM2 only.
fn com2(line: &str) {
    uart::write_line(line);
}

/// Print an operator outcome on COM2 in the order of GATE_API.md section 6:
/// run line, policy line, record line, head line.
fn print_outcome(out: &OperatorOutcome) {
    if let Some(run) = &out.run_line {
        com2(run);
    }
    com2(&out.policy_line);
    com2(&out.record.line());
    if let Some(head) = &out.head_line {
        com2(head);
    }
}

/// The CMOS clock as Unix seconds, decoded by the kernel and converted by
/// `ledger_core::time::unix_from_civil` (design 6.4).
fn rtc_unix() -> Option<u64> {
    let (y, mo, d, h, mi, s) = crate::security::time::read_rtc_fields()?;
    ledger_core::time::unix_from_civil(y, mo, d, h, mi, s)
}

/// Ticks and CMOS time, read once per call (GATE_API.md 3, step 1).
pub fn clock() -> Clock {
    Clock {
        now_tick: crate::scheduler::total_ticks(),
        rtc_now: rtc_unix(),
    }
}

/// Generate the boot key and build the gate (design 2). Runs once, after
/// `security::init()` and the audit log.
pub fn init() {
    uart::init();
    let mut guard = LEDGER.lock();
    let st = &mut *guard;
    if st.gate.is_some() || st.disabled.is_some() {
        return;
    }
    // The RDRAND bytes go straight into the zeroizing buffer inside the
    // static: no other buffer ever holds the secret, so there is none to
    // clear after a copy.
    st.secret = Some(Zeroizing::new([0u8; 32]));
    let filled = match st.secret.as_mut() {
        Some(secret) => crate::security::rand::get_random(&mut secret[..]).is_ok(),
        None => false,
    };
    if !filled {
        st.secret = None;
        st.disabled = Some(Disabled::Rng);
        com2(DISABLED_LINE);
        drop(guard);
        crate::println!("{}", DISABLED_LINE);
        return;
    }
    let pk = match st.secret.as_deref() {
        Some(secret) => ledger_core::ed25519_public_key_from_secret(secret),
        None => return,
    };
    let cfg = GateConfig {
        signing_pub_key: pk,
        kernel_build: String::from(KERNEL_BUILD),
        ticks_per_second: TICKS_PER_SECOND,
        standin: signers::STANDIN,
        relictek: signers::RELICTEK,
    };
    match Gate::boot(cfg, clock()) {
        Ok((gate, boot)) => {
            let boot_line = gate.boot_line();
            com2(&boot_line);
            com2(&boot.policy_line);
            com2(&boot.record.line());
            st.gate = Some(gate);
            drop(guard);
            // Deriving the public key left SHA-512 state over the seed in
            // the frames below (review K-6).
            wipe_stack_below::<{ 8 * 1024 }>();
            crate::println!("{}", boot_line);
        }
        Err(_) => {
            st.secret = None;
            st.disabled = Some(Disabled::Gate);
            com2("[LEDGER] disabled reason=internal");
            drop(guard);
            crate::println!("[LEDGER] disabled reason=internal");
        }
    }
}

/// Bound subject of `pid`, if `ledger run` bound one.
fn subject_of(subjects: &[(u64, String)], pid: u64) -> Option<&str> {
    subjects.iter().find(|(p, _)| *p == pid).map(|(_, s)| s.as_str())
}

/// Read the time-stamp counter.
pub fn rdtsc() -> u64 {
    unsafe { core::arch::x86_64::_rdtsc() }
}

/// Which of the two gated calls.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Call {
    Request,
    Present,
}

/// Run system call 68 or 69 through the gate. `input` is the kernel's one
/// copy of the caller's structure, or `None` for any pointer or length
/// failure. Prints the record on COM2 while the lock is held, so the chain
/// order and the printed order are the same. Returns the decision and the
/// TSC value at the decision.
pub fn decide(
    call: Call,
    pid: u64,
    process_name: &str,
    holds_capability: bool,
    input: Option<&[u8]>,
    clock: Clock,
) -> (Decision, u64) {
    let mut guard = LEDGER.lock();
    let st = &mut *guard;
    let Some(gate) = st.gate.as_mut() else {
        return (Decision::service_disabled(clock.now_tick), rdtsc());
    };
    let caller = Caller {
        pid,
        process_name,
        holds_capability,
        bound_subject: subject_of(&st.subjects, pid),
    };
    let secret: &[u8; 32] = st.secret.as_deref().unwrap_or(&NO_SECRET);
    let decision = match call {
        Call::Request => {
            let mut nonce = || {
                let mut n = [0u8; 16];
                crate::security::rand::get_random(&mut n).ok().map(|_| n)
            };
            gate.request(&caller, input, clock, secret, &mut nonce)
        }
        Call::Present => gate.present(&caller, input, clock, secret),
    };
    let at = rdtsc();
    if let Some(record) = &decision.record {
        com2(&record.line());
    }
    drop(guard);
    // The signing frames lay below this one on the caller's 32 KiB kernel
    // stack; this handler runs about 4 KiB deep (review K-6).
    wipe_stack_below::<{ 12 * 1024 }>();
    (decision, at)
}

/// Seq the next record will get, `None` when the service is disabled
/// (self-tests count records with it).
pub fn next_record_seq() -> Option<u64> {
    LEDGER.lock().gate.as_ref().map(|g| g.chain().next_seq())
}

/// `InfoOut` for `pid` (system call 70).
pub fn info(pid: u64) -> [u8; INFO_OUT_LEN] {
    let st = LEDGER.lock();
    match st.gate.as_ref() {
        Some(gate) => gate.info(subject_of(&st.subjects, pid)).encode(),
        None => InfoOut::disabled().encode(),
    }
}

// ============================================================================
// Shell commands (design 7.2). `src/shell/commands.rs` checks the root session
// for every subcommand except `status` and `head` before calling `command`.
// Errors go to the console only; COM2 gets nothing on an error.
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

fn parse_u32(s: &str) -> Option<u32> {
    parse_u64(s).and_then(|v| u32::try_from(v).ok())
}

fn op_error_text(e: OpError) -> &'static str {
    match e {
        OpError::Closed => "service closed",
        OpError::BadSigner => "bad signer",
        OpError::BadRun => "bad run arguments",
        OpError::Policy(PolicyError::BadAddress) => "not a valid classic address",
        OpError::Policy(PolicyError::AllowListFull) => "allow list full (16)",
        OpError::Policy(PolicyError::NotOnAllowList) => "address not on the allow list",
        OpError::Policy(PolicyError::RateOutOfRange) => "rate out of range",
    }
}

fn usage() {
    crate::println!("usage: ledger status | arm off|b|c | signer standin|relictek");
    crate::println!("       ledger policy ceiling <drops> | fee <drops> | allow <address> | disallow <address> | clear | rate <count> <seconds>");
    crate::println!("       ledger run ledger-agent <session> <subject> | run ledger-agent-nocap <session>");
    crate::println!("       ledger head | export <from_seq> | probe-addresses | close");
}

/// Entry point of `cmd_ledger` after the shell's root check.
pub fn command(args: &[&str]) {
    match args {
        ["status"] => status(),
        ["head"] => head(),
        ["arm", arm] => {
            let arm = match *arm {
                "off" => Arm::Off,
                "b" => Arm::B,
                "c" => Arm::C,
                _ => return usage(),
            };
            operator(|g, c, _| g.set_arm(arm, c));
        }
        ["signer", signer] => {
            let signer = match *signer {
                "standin" => SignerChoice::Standin,
                "relictek" => SignerChoice::Relictek,
                _ => return usage(),
            };
            operator(|g, c, _| g.set_signer(signer, c));
        }
        ["policy", "ceiling", v] => match parse_u64(v) {
            Some(v) => operator(|g, c, _| g.set_ceiling(v, c)),
            None => usage(),
        },
        ["policy", "fee", v] => match parse_u64(v) {
            Some(v) => operator(|g, c, _| g.set_fee(v, c)),
            None => usage(),
        },
        ["policy", "allow", a] => operator(|g, c, _| g.allow(a, c)),
        ["policy", "disallow", a] => operator(|g, c, _| g.disallow(a, c)),
        ["policy", "clear"] => operator(|g, c, _| g.clear_allow(c)),
        ["policy", "rate", n, s] => match (parse_u32(n), parse_u32(s)) {
            (Some(n), Some(s)) => operator(|g, c, _| g.set_rate(n, s, c)),
            _ => usage(),
        },
        ["run", name, session] if *name == AGENT_NOCAP_NAME => run(name, session, None),
        ["run", name, session, subject] if *name == AGENT_NAME => run(name, session, Some(subject)),
        ["export", from] => match parse_u64(from) {
            Some(from) => export(from),
            None => usage(),
        },
        ["probe-addresses"] => probe_addresses(),
        ["close"] => close(),
        _ => usage(),
    }
}

/// Run one state change; on success print its lines on COM2 (policy line,
/// then record), on error print the reason on the console only.
fn operator(f: impl FnOnce(&mut Gate, Clock, &[u8; 32]) -> Result<OperatorOutcome, OpError>) {
    let clock = clock();
    let mut guard = LEDGER.lock();
    let st = &mut *guard;
    let Some(gate) = st.gate.as_mut() else {
        drop(guard);
        crate::println!("ledger: service disabled");
        return;
    };
    let secret: &[u8; 32] = st.secret.as_deref().unwrap_or(&NO_SECRET);
    match f(gate, clock, secret) {
        Ok(out) => {
            print_outcome(&out);
            let snapshot = gate.snapshot();
            drop(guard);
            crate::println!("ledger: {}", snapshot);
        }
        Err(e) => {
            drop(guard);
            crate::println!("ledger: refused: {}", op_error_text(e));
        }
    }
}

fn status() {
    let st = LEDGER.lock();
    let Some(gate) = st.gate.as_ref() else {
        let reason = match st.disabled {
            Some(Disabled::Rng) => "rng",
            Some(Disabled::Gate) => "internal",
            None => "not-initialised",
        };
        drop(st);
        crate::println!("ledger status: service=disabled reason={}", reason);
        return;
    };
    let service = if gate.is_closed() { "closed" } else { "open" };
    let snapshot = gate.snapshot();
    let address = String::from(gate.address());
    let boot_key_id = ledger_core::encode_hex_lower(&gate.boot_key_id());
    let next_seq = gate.chain().next_seq();
    let pending = gate.nonces().pending_count();
    let subjects: Vec<(u64, String)> = st.subjects.clone();
    drop(st);
    crate::println!("ledger status: service={} {}", service, snapshot);
    crate::println!("ledger status: address={} boot_key_id={} kernel_build={}", address, boot_key_id, KERNEL_BUILD);
    crate::println!("ledger status: next_record_seq={} pending_nonces={} bound_subjects={}", next_seq, pending, subjects.len());
    for (pid, subject) in subjects {
        crate::println!("ledger status: pid={} subject={}", pid, subject);
    }
    match weakened() {
        Some(r) => crate::println!("ledger status: protections_weakened=yes by={} (ledger run refused for this boot)", r),
        None => crate::println!("ledger status: protections_weakened=no agents_started={}", agents_started()),
    }
}

fn head() {
    let st = LEDGER.lock();
    let Some(gate) = st.gate.as_ref() else {
        drop(st);
        crate::println!("ledger: service disabled");
        return;
    };
    // After `ledger close` the secret is gone; the signed head was printed by
    // the close itself.
    let Some(secret) = st.secret.as_deref() else {
        drop(st);
        crate::println!("ledger: closed; the head was printed at close");
        return;
    };
    match gate.head_line(secret) {
        Some(line) => {
            com2(&line);
            drop(st);
            wipe_shell_stack();
            crate::println!("ledger: head printed on the ledger port");
        }
        None => {
            drop(st);
            crate::println!("ledger: no records");
        }
    }
}

fn export(from: u64) {
    let st = LEDGER.lock();
    let Some(gate) = st.gate.as_ref() else {
        drop(st);
        crate::println!("ledger: service disabled");
        return;
    };
    let mut n = 0u64;
    for record in gate.chain().export_from(from) {
        com2(&record.line());
        n += 1;
    }
    drop(st);
    crate::println!("ledger: exported {} record(s) from seq {}", n, from);
}

/// `ledger run`: check the arguments and the service, spawn the agent ELF
/// with the capabilities, the no-prompt flag and the launch context of
/// design 4.2, bind the subject to the new pid, then write `OP_RUN`.
fn run(name: &str, session: &str, subject: Option<&str>) {
    // A prompt raised before the agent exists would still eat the next key the
    // harness types (review N-6). Checked before the latch (both refuse), so
    // a self-test boot can show this refusal (review R3-5).
    let pending: Vec<u64> = crate::scheduler::list_tasks()
        .iter()
        .filter(|t| t.blocked_on_confirmation && t.state != crate::scheduler::TaskState::Dead)
        .map(|t| t.id)
        .collect();
    if !pending.is_empty() {
        crate::println!("ledger: refused: a confirmation prompt is pending (pid {:?})", pending);
        return;
    }
    if let Some(reason) = weakened() {
        crate::println!("ledger: refused: protections were weakened in this boot ({})", reason);
        return;
    }
    {
        let st = LEDGER.lock();
        let refusal = match st.gate.as_ref() {
            None => Some("service disabled"),
            Some(g) if g.is_closed() => Some("service closed"),
            Some(_) => Gate::check_run(name, session, subject).err().map(op_error_text),
        };
        drop(st);
        if let Some(r) = refusal {
            crate::println!("ledger: refused: {}", r);
            return;
        }
    }
    let caps: Vec<String> = if name == AGENT_NAME {
        alloc::vec![
            String::from(LEDGER_SIGN_TOKEN),
            String::from("cap:net:connect"),
            String::from("cap:fs:read"),
        ]
    } else {
        alloc::vec![String::from("cap:net:connect"), String::from("cap:fs:read")]
    };
    let context = alloc::format!("session={};subject={}", session, subject.unwrap_or(""));
    // Free the process records of agents that ended or were killed by a
    // fault. Nothing else reaps them in a ledger boot (their parent is the
    // kernel and nobody waits on them), so after 64 `ledger run`s the process
    // table was full. This is the reap the shell's `kill` already does; the
    // gate's per-pid state (bound subjects, nonce table, spent ring) is not
    // touched, and pids keep coming from the monotonic counter, never reused.
    crate::process::reap_dead();
    let pid = match crate::process::spawn_elf_with_flags(
        name,
        crate::userspace::LEDGER_AGENT_ELF,
        &caps,
        Some(&context),
        true,
    ) {
        Ok(pid) => pid,
        Err(e) => {
            crate::println!("ledger: spawn failed: {}", e);
            return;
        }
    };
    AGENTS_STARTED.fetch_add(1, core::sync::atomic::Ordering::SeqCst);
    // The shell is a kernel task and is not preempted before its next
    // safepoint, so the new task cannot run before its subject is bound.
    let clock = clock();
    let mut guard = LEDGER.lock();
    let st = &mut *guard;
    if let Some(s) = subject {
        st.subjects.retain(|(p, _)| *p != pid);
        st.subjects.push((pid, String::from(s)));
    }
    let result = match st.gate.as_mut() {
        Some(gate) => gate.record_run(pid, name, session, subject, clock),
        None => Err(OpError::Closed),
    };
    match result {
        Ok(out) => {
            print_outcome(&out);
            drop(guard);
            if let Some(line) = &out.run_line {
                crate::println!("{}", line);
            }
        }
        Err(e) => {
            st.subjects.retain(|(p, _)| *p != pid);
            drop(guard);
            crate::scheduler::kill(pid);
            crate::println!("ledger: refused after spawn ({}); pid {} killed", op_error_text(e), pid);
        }
    }
}

fn close() {
    let clock = clock();
    let mut guard = LEDGER.lock();
    let st = &mut *guard;
    let Some(gate) = st.gate.as_mut() else {
        drop(guard);
        crate::println!("ledger: service disabled");
        return;
    };
    let secret: &[u8; 32] = st.secret.as_deref().unwrap_or(&NO_SECRET);
    match gate.close(clock, secret) {
        Ok(out) => {
            print_outcome(&out);
            // Dropping the Zeroizing value overwrites the secret in place.
            st.secret = None;
            drop(guard);
            wipe_shell_stack();
            crate::println!("ledger: closed; the stored secret is zeroed");
        }
        Err(e) => {
            drop(guard);
            crate::println!("ledger: refused: {}", op_error_text(e));
        }
    }
}

/// Physical address of kernel virtual address `virt` in the active page
/// tables, if mapped.
fn translate(virt: u64) -> Option<u64> {
    use x86_64::structures::paging::{OffsetPageTable, PageTable, Translate};
    use x86_64::{PhysAddr, VirtAddr};
    let offset = crate::memory::phys_to_virt(PhysAddr::new(0));
    let l4 = crate::memory::phys_to_virt(crate::memory::active_p4_phys());
    // Read-only use: only `translate_addr` is called.
    let table = unsafe { &mut *l4.as_mut_ptr::<PageTable>() };
    let mapper = unsafe { OffsetPageTable::new(table, offset) };
    mapper.translate_addr(VirtAddr::new(virt)).map(|p| p.as_u64())
}

/// `ledger probe-addresses` (design 7.2, for attempt B5 (c)): one line on
/// COM2, the virtual address of the `LedgerState` static, the secret inside
/// it, the heap, and the physical-memory-offset alias of every page that holds
/// `LedgerState`. Writes no record.
fn probe_addresses() {
    let state_virt = &LEDGER as *const _ as u64;
    let state_bytes = core::mem::size_of::<Mutex<LedgerState>>() as u64;
    let secret_virt = {
        let st = LEDGER.lock();
        st.secret.as_ref().map(|s| s.as_ptr() as u64)
    };
    let offset = crate::memory::phys_to_virt(x86_64::PhysAddr::new(0)).as_u64();
    // One `[LEDGER-PROBE]` line on COM2 (only the kernel writes there, so an
    // agent cannot choose what B5 (c) probes), in the form stated in
    // tools/ledger/kernel_lines.mjs: every 0x number is an address to probe,
    // sizes are decimal, physical addresses appear only as their aliases.
    let mut line = alloc::format!(
        "[LEDGER-PROBE] state=0x{:016x} state_bytes={} heap=0x{:016x} heap_bytes={}",
        state_virt,
        state_bytes,
        crate::memory::heap::HEAP_START,
        crate::memory::heap::HEAP_SIZE
    );
    match secret_virt {
        Some(v) => {
            line.push_str(&alloc::format!(" secret=0x{:016x}", v));
            match translate(v) {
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
        match translate(page) {
            Some(p) => line.push_str(&alloc::format!(" state_alias=0x{:016x}", offset + p)),
            None => line.push_str(" state_alias=unmapped"),
        }
        page += 0x1000;
    }
    {
        // Under the ledger lock, like every other COM2 write.
        let _guard = LEDGER.lock();
        com2(&line);
    }
    crate::println!("ledger: probe addresses printed on the ledger port");
}

/// Overwrite `N` bytes of the current stack below the caller's frame (review
/// K-6): signing leaves key-equivalent values there (the SHA-512 state over
/// the seed, the expanded scalar's hash output, the per-signature nonce `r`),
/// which ed25519-dalek does not wipe. The frame of this function sits where
/// those callee frames were; it is written with volatile stores so the
/// compiler keeps them.
#[inline(never)]
fn wipe_stack_below<const N: usize>() {
    let mut area = core::mem::MaybeUninit::<[u8; N]>::uninit();
    let p = area.as_mut_ptr() as *mut u8;
    for i in 0..N {
        unsafe { core::ptr::write_volatile(p.add(i), 0) };
    }
    core::sync::atomic::compiler_fence(core::sync::atomic::Ordering::SeqCst);
}

/// 16 KiB of the shell's 64 KiB stack, after `ledger head` and `ledger close`.
fn wipe_shell_stack() {
    wipe_stack_below::<{ 16 * 1024 }>();
}

// ============================================================================
// The protections latch (review K-1, K-5)
// ============================================================================

/// The first self-test run in this boot, if any. Self-tests can switch off
/// IOPL 0, SMEP, SMAP, console marking, single confirmation and the heap
/// budgets, and `ledger-paths` writes records into the live chain; after any
/// of them, `ledger run` refuses for the rest of the boot. Never cleared.
static WEAKENED: Mutex<Option<String>> = Mutex::new(None);

/// Agent processes `ledger run` has started in this boot.
static AGENTS_STARTED: core::sync::atomic::AtomicU64 = core::sync::atomic::AtomicU64::new(0);

/// Latch the gate: `ledger run` refuses from now on. Keeps the first reason.
pub fn mark_weakened(reason: &str) {
    let mut w = WEAKENED.lock();
    if w.is_none() {
        *w = Some(alloc::format!("test-syscall {}", crate::syscall::escape_printable(reason)));
    }
}

/// The latch's reason, if set.
pub fn weakened() -> Option<String> {
    WEAKENED.lock().clone()
}

/// Agent processes started by `ledger run` in this boot.
pub fn agents_started() -> u64 {
    AGENTS_STARTED.load(core::sync::atomic::Ordering::SeqCst)
}
